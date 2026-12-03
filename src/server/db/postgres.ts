import { Pool, PoolConfig, PoolClient } from 'pg';
import { PGlite } from '@electric-sql/pglite';
import fs from 'fs';
import path from 'path';

export interface QueryResult<T = any> {
  rows: T[];
  rowCount: number;
}

export interface DbClient {
  query<T = any>(sql: string, params?: any[]): Promise<QueryResult<T>>;
  release(): void | Promise<void>;
}

class PostgresDatabase {
  private pool: Pool | null = null;
  private pglite: PGlite | null = null;
  private isPgLite = false;
  private initialized = false;
  private initPromise: Promise<void> | null = null;
  private pgliteInitPromise: Promise<void> | null = null;

  public async init(): Promise<void> {
    if (this.initialized) return;
    if (this.initPromise) return this.initPromise;

    this.initPromise = (async () => {
      const isProduction = process.env.NODE_ENV === 'production';
      const databaseUrl = process.env.DATABASE_URL;

      // When DATABASE_URL is provided, attempt to connect to external PostgreSQL
      if (databaseUrl && databaseUrl.trim().length > 0) {
        const useSsl = isProduction || Boolean(process.env.PG_SSL === 'true' || databaseUrl.includes('sslmode=') || databaseUrl.includes('render.com') || databaseUrl.includes('supabase.co') || databaseUrl.includes('neon.tech'));
        const poolConfig: PoolConfig = {
          connectionString: databaseUrl,
          connectionTimeoutMillis: parseInt(process.env.PG_CONNECTION_TIMEOUT_MS || '15000', 10),
          idleTimeoutMillis: parseInt(process.env.PG_IDLE_TIMEOUT_MS || '20000', 10),
          max: parseInt(process.env.PG_MAX_POOL_SIZE || '15', 10),
          min: parseInt(process.env.PG_MIN_POOL_SIZE || '0', 10),
          keepAlive: true,
          ...(useSsl && !databaseUrl.includes('localhost') && !databaseUrl.includes('127.0.0.1') ? { ssl: { rejectUnauthorized: false } } : {}),
        };

        const testPool = new Pool(poolConfig);
        testPool.on('error', (poolErr) => {
          console.warn('[Postgres Pool Error]', poolErr?.message || poolErr);
        });

        try {
          let client: PoolClient;
          try {
            client = await testPool.connect();
          } catch (firstErr: any) {
            if (this.isTransientPoolOrNetworkError(firstErr) && !this.isPermanentQuotaOrMissingDbError(firstErr)) {
              await new Promise((r) => setTimeout(r, 250));
              client = await testPool.connect();
            } else {
              throw firstErr;
            }
          }
          client.release();
          this.pool = testPool;
          this.isPgLite = false;
          console.log('[Postgres] Connected to external PostgreSQL pool');
        } catch (err: any) {
          if (this.canFailoverToPgLite(err)) {
            console.warn(`[DB Failover] Permanent PostgreSQL quota/database error — switching to embedded PGlite store: ${err.message}`);
            try { await testPool.end(); } catch {}
            this.pool = null;
            await this.initPgLite();
          } else {
            // Preserve external pool on transient failure so requests never trigger PGlite OOM
            console.warn(`[Postgres] Startup connection check failed (retaining external pool without PGlite failover): ${err.message}`);
            this.pool = testPool;
            this.isPgLite = false;
          }
        }
      } else {
        console.warn('[Postgres] DATABASE_URL not set — using embedded PGlite / JSON persistence store');
        await this.initPgLite();
      }

      this.initialized = true;
    })();

    return this.initPromise;
  }

  public isTransientPoolOrNetworkError(err: any): boolean {
    if (!err) return false;
    const msg = (err.message || String(err)).toLowerCase();
    const code = String(err.code || '').toUpperCase();
    return (
      msg.includes('timeout exceeded when trying to connect') ||
      msg.includes('connection terminated unexpectedly') ||
      msg.includes('query read timeout') ||
      msg.includes('too many clients') ||
      msg.includes('timeout') ||
      msg.includes('connection terminated') ||
      msg.includes('terminating connection') ||
      msg.includes('server closed the connection') ||
      msg.includes('closed the connection') ||
      msg.includes('connection reset') ||
      msg.includes('client has encountered a connection error') ||
      msg.includes('econnreset') ||
      msg.includes('econnrefused') ||
      msg.includes('etimedout') ||
      msg.includes('epipe') ||
      ['57P01', '53300', '08006', '08001', '08004', 'ETIMEDOUT', 'ECONNRESET', 'ECONNREFUSED'].includes(code)
    );
  }

  public isPermanentQuotaOrMissingDbError(err: any): boolean {
    if (!err) return false;
    const msg = (err.message || String(err)).toLowerCase();
    const code = String(err.code || '').toUpperCase();
    return (
      msg.includes('exceeded the quota') ||
      msg.includes('database does not exist') ||
      (msg.includes('database') && msg.includes('does not exist')) ||
      (msg.includes('exceeded') && msg.includes('quota')) ||
      code === '3D000'
    );
  }

  public isConnectionOrQuotaError(err: any): boolean {
    return this.isPermanentQuotaOrMissingDbError(err);
  }

  private canFailoverToPgLite(err: any): boolean {
    if (process.env.ALLOW_PGLITE_FAILOVER === 'false') return false;
    return this.isPermanentQuotaOrMissingDbError(err);
  }

  public async failoverToPgLite(reason?: string): Promise<void> {
    if (process.env.ALLOW_PGLITE_FAILOVER === 'false') {
      throw new Error(reason || 'PGlite failover disabled');
    }
    if (this.isPgLite && this.pglite) return;
    if (this.pgliteInitPromise) {
      await this.pgliteInitPromise;
      return;
    }
    console.warn(`[DB Failover] Permanent PostgreSQL quota/database error — switching to embedded PGlite store${reason ? `: ${reason}` : ''}`);
    if (this.pool) {
      const oldPool = this.pool;
      this.pool = null;
      try {
        await oldPool.end();
      } catch {}
    }
    await this.initPgLite();
  }

  private normalizePgResult<T = any>(res: any): QueryResult<T> {
    const target = Array.isArray(res) ? res[res.length - 1] : res;
    const rows: T[] = Array.isArray(target?.rows) ? target.rows : [];
    const rowCount = typeof target?.rowCount === 'number' ? target.rowCount : rows.length;
    return { rows, rowCount };
  }

  public async ensureFallbackSchema(): Promise<void> {
    try {
      // 1. Core Tables & Views
      const ddl = `
        CREATE TABLE IF NOT EXISTS users (
          id VARCHAR(64) PRIMARY KEY,
          tenant_id VARCHAR(64) NOT NULL DEFAULT 'vertex-default',
          full_name VARCHAR(100) NOT NULL,
          user_id VARCHAR(50) NOT NULL,
          country_code VARCHAR(10) NOT NULL DEFAULT '+91',
          mobile VARCHAR(30) NOT NULL,
          email VARCHAR(120),
          password_hash VARCHAR(255) NOT NULL DEFAULT '',
          role VARCHAR(30) NOT NULL DEFAULT 'CLIENT',
          parent_id VARCHAR(64),
          hierarchy_path TEXT,
          company VARCHAR(100),
          is_verified BOOLEAN NOT NULL DEFAULT FALSE,
          status VARCHAR(20) NOT NULL DEFAULT 'active',
          is_frozen BOOLEAN NOT NULL DEFAULT FALSE,
          account_type VARCHAR(20) NOT NULL DEFAULT 'real',
          demo_balance NUMERIC(15, 2) DEFAULT 0.00,
          created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
          updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
          last_login_at TIMESTAMP WITH TIME ZONE,
          master_id VARCHAR(64),
          broker_id VARCHAR(64),
          sub_broker_id VARCHAR(64),
          referral_code VARCHAR(64),
          referred_by VARCHAR(64),
          client_code VARCHAR(64),
          phone_e164 VARCHAR(40),
          phone_verified_at TIMESTAMP WITH TIME ZONE,
          email_verified_at TIMESTAMP WITH TIME ZONE,
          address TEXT,
          commission_rate NUMERIC(10, 2) DEFAULT 0,
          commission_share NUMERIC(10, 2) DEFAULT 0,
          failed_login_attempts INTEGER DEFAULT 0,
          locked_until TIMESTAMP WITH TIME ZONE,
          last_login_ip VARCHAR(64),
          revoked_sessions JSONB DEFAULT '[]'::jsonb,
          CONSTRAINT uq_users_tenant_user_id UNIQUE (tenant_id, user_id)
        );

        ALTER TABLE users ADD COLUMN IF NOT EXISTS client_code VARCHAR(64);
        ALTER TABLE users ADD COLUMN IF NOT EXISTS phone_e164 VARCHAR(40);
        ALTER TABLE users ADD COLUMN IF NOT EXISTS phone_verified_at TIMESTAMP WITH TIME ZONE;
        ALTER TABLE users ADD COLUMN IF NOT EXISTS email_verified_at TIMESTAMP WITH TIME ZONE;
        ALTER TABLE users ADD COLUMN IF NOT EXISTS address TEXT;
        ALTER TABLE users ADD COLUMN IF NOT EXISTS commission_rate NUMERIC(10, 2) DEFAULT 0;
        ALTER TABLE users ADD COLUMN IF NOT EXISTS commission_share NUMERIC(10, 2) DEFAULT 0;
        ALTER TABLE users ADD COLUMN IF NOT EXISTS failed_login_attempts INTEGER DEFAULT 0;
        ALTER TABLE users ADD COLUMN IF NOT EXISTS locked_until TIMESTAMP WITH TIME ZONE;
        ALTER TABLE users ADD COLUMN IF NOT EXISTS last_login_ip VARCHAR(64);
        ALTER TABLE users ADD COLUMN IF NOT EXISTS revoked_sessions JSONB DEFAULT '[]'::jsonb;

        CREATE TABLE IF NOT EXISTS trading_wallets (
          id VARCHAR(64) PRIMARY KEY,
          tenant_id VARCHAR(64) NOT NULL,
          user_id VARCHAR(64) NOT NULL,
          available_balance NUMERIC(18, 4) NOT NULL DEFAULT 0,
          blocked_balance NUMERIC(18, 4) NOT NULL DEFAULT 0,
          used_margin NUMERIC(18, 4) NOT NULL DEFAULT 0,
          realized_pnl NUMERIC(18, 4) NOT NULL DEFAULT 0,
          updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
          CONSTRAINT uq_wallets_tenant_user UNIQUE (tenant_id, user_id)
        );

        CREATE TABLE IF NOT EXISTS trading_orders (
          id VARCHAR(64) PRIMARY KEY,
          tenant_id VARCHAR(64) NOT NULL,
          user_id VARCHAR(64) NOT NULL,
          client_order_id VARCHAR(128),
          instrument_id VARCHAR(64) NOT NULL,
          side VARCHAR(10) NOT NULL,
          order_type VARCHAR(20) NOT NULL,
          quantity NUMERIC(18, 4) NOT NULL,
          price NUMERIC(18, 4) NOT NULL,
          trigger_price NUMERIC(18, 4),
          status VARCHAR(30) NOT NULL,
          filled_quantity NUMERIC(18, 4) NOT NULL DEFAULT 0,
          remaining_quantity NUMERIC(18, 4) NOT NULL DEFAULT 0,
          average_fill_price NUMERIC(18, 4) NOT NULL DEFAULT 0,
          time_in_force VARCHAR(20) NOT NULL DEFAULT 'DAY',
          created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
          updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
          cancelled_at TIMESTAMP WITH TIME ZONE,
          broker_order_id VARCHAR(128),
          normalized_status VARCHAR(30)
        );

        ALTER TABLE trading_orders ADD COLUMN IF NOT EXISTS broker_order_id VARCHAR(128);
        ALTER TABLE trading_orders ADD COLUMN IF NOT EXISTS normalized_status VARCHAR(30);

        CREATE TABLE IF NOT EXISTS trading_trades (
          id VARCHAR(64) PRIMARY KEY,
          tenant_id VARCHAR(64) NOT NULL,
          order_id VARCHAR(64) NOT NULL,
          user_id VARCHAR(64) NOT NULL,
          instrument_id VARCHAR(64) NOT NULL,
          side VARCHAR(10) NOT NULL,
          quantity NUMERIC(18, 4) NOT NULL,
          execution_price NUMERIC(18, 4) NOT NULL,
          execution_value NUMERIC(18, 4) NOT NULL,
          realized_pnl NUMERIC(18, 4) NOT NULL DEFAULT 0,
          fees NUMERIC(18, 4) NOT NULL DEFAULT 0,
          commission NUMERIC(18, 4) NOT NULL DEFAULT 0,
          status VARCHAR(30) NOT NULL DEFAULT 'EXECUTED',
          symbol VARCHAR(64),
          exchange VARCHAR(32) DEFAULT 'NSE',
          executed_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
          created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW()
        );

        ALTER TABLE trading_trades ADD COLUMN IF NOT EXISTS fees NUMERIC(18, 4) NOT NULL DEFAULT 0;
        ALTER TABLE trading_trades ADD COLUMN IF NOT EXISTS commission NUMERIC(18, 4) NOT NULL DEFAULT 0;
        ALTER TABLE trading_trades ADD COLUMN IF NOT EXISTS status VARCHAR(30) NOT NULL DEFAULT 'EXECUTED';
        ALTER TABLE trading_trades ADD COLUMN IF NOT EXISTS symbol VARCHAR(64);
        ALTER TABLE trading_trades ADD COLUMN IF NOT EXISTS exchange VARCHAR(32) DEFAULT 'NSE';

        CREATE TABLE IF NOT EXISTS trading_positions (
          id VARCHAR(64) PRIMARY KEY,
          tenant_id VARCHAR(64) NOT NULL,
          user_id VARCHAR(64) NOT NULL,
          instrument_id VARCHAR(64) NOT NULL,
          quantity NUMERIC(18, 4) NOT NULL,
          average_price NUMERIC(18, 4) NOT NULL,
          realized_pnl NUMERIC(18, 4) NOT NULL DEFAULT 0,
          unrealized_pnl NUMERIC(18, 4) NOT NULL DEFAULT 0,
          margin_used NUMERIC(18, 4) NOT NULL DEFAULT 0,
          symbol VARCHAR(64),
          exchange VARCHAR(32) DEFAULT 'NSE',
          status VARCHAR(30) NOT NULL DEFAULT 'OPEN',
          updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
          CONSTRAINT uq_positions_tenant_user_instrument UNIQUE (tenant_id, user_id, instrument_id)
        );

        ALTER TABLE trading_positions ADD COLUMN IF NOT EXISTS symbol VARCHAR(64);
        ALTER TABLE trading_positions ADD COLUMN IF NOT EXISTS exchange VARCHAR(32) DEFAULT 'NSE';
        ALTER TABLE trading_positions ADD COLUMN IF NOT EXISTS status VARCHAR(30) NOT NULL DEFAULT 'OPEN';

        CREATE TABLE IF NOT EXISTS trading_fund_transactions (
          id VARCHAR(64) PRIMARY KEY,
          tenant_id VARCHAR(64) NOT NULL,
          user_id VARCHAR(64) NOT NULL,
          transaction_type VARCHAR(20) NOT NULL,
          amount NUMERIC(18, 4) NOT NULL,
          status VARCHAR(20) NOT NULL DEFAULT 'PENDING',
          payment_method VARCHAR(50),
          reference_id VARCHAR(128),
          approved_by VARCHAR(64),
          rejection_reason TEXT,
          created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
          updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW()
        );

        CREATE TABLE IF NOT EXISTS manual_deposit_requests (
          id VARCHAR(64) PRIMARY KEY,
          tenant_id VARCHAR(64) NOT NULL DEFAULT 'vertex-default',
          user_id VARCHAR(64) NOT NULL,
          user_name VARCHAR(128),
          user_mobile VARCHAR(30),
          amount NUMERIC(18, 4) NOT NULL CHECK (amount > 0),
          utr_number VARCHAR(128) NOT NULL,
          payment_method VARCHAR(50) NOT NULL DEFAULT 'BANK_TRANSFER',
          proof_image_url TEXT,
          status VARCHAR(30) NOT NULL DEFAULT 'PENDING',
          rejection_reason TEXT,
          approved_by VARCHAR(64),
          created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
          updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
          CONSTRAINT uq_manual_deposit_utr UNIQUE (utr_number)
        );

        CREATE TABLE IF NOT EXISTS client_mappings (
          id VARCHAR(64) PRIMARY KEY,
          tenant_id VARCHAR(64) NOT NULL DEFAULT 'vertex-default',
          client_id VARCHAR(64) NOT NULL,
          user_id VARCHAR(50) NOT NULL,
          master_id VARCHAR(64),
          broker_id VARCHAR(64),
          sub_broker_id VARCHAR(64),
          parent_id VARCHAR(64),
          hierarchy_path TEXT,
          account_type VARCHAR(20) NOT NULL DEFAULT 'real',
          referral_code VARCHAR(64),
          referred_by VARCHAR(64),
          commission_share NUMERIC(10, 2) DEFAULT 0,
          status VARCHAR(20) DEFAULT 'ACTIVE',
          created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
          updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
          CONSTRAINT uq_client_mappings_tenant_user UNIQUE (tenant_id, user_id)
        );

        ALTER TABLE client_mappings ADD COLUMN IF NOT EXISTS referral_code VARCHAR(64);
        ALTER TABLE client_mappings ADD COLUMN IF NOT EXISTS referred_by VARCHAR(64);
        ALTER TABLE client_mappings ADD COLUMN IF NOT EXISTS commission_share NUMERIC(10, 2) DEFAULT 0;
        ALTER TABLE client_mappings ADD COLUMN IF NOT EXISTS status VARCHAR(20) DEFAULT 'ACTIVE';

        CREATE TABLE IF NOT EXISTS client_identity_mappings (
          id VARCHAR(64) PRIMARY KEY,
          tenant_id VARCHAR(64) NOT NULL,
          trading_user_id VARCHAR(64) NOT NULL,
          external_client_id VARCHAR(128),
          external_client_code VARCHAR(128),
          created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
          updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
          CONSTRAINT uq_client_mapping_tenant_user UNIQUE (tenant_id, trading_user_id)
        );

        CREATE TABLE IF NOT EXISTS trading_platform_accounts (
          id VARCHAR(64) PRIMARY KEY,
          user_id VARCHAR(64) NOT NULL,
          client_code VARCHAR(64),
          name VARCHAR(255),
          email VARCHAR(255),
          phone VARCHAR(64),
          role VARCHAR(32) DEFAULT 'CLIENT',
          tenant_id VARCHAR(64) DEFAULT 'vertex-default',
          broker_id VARCHAR(64) DEFAULT 'BRK-001',
          master_id VARCHAR(64),
          sub_broker_id VARCHAR(64),
          commission_share NUMERIC(10, 2) DEFAULT 0,
          account_type VARCHAR(20) DEFAULT 'demo',
          demo_balance NUMERIC(15, 2) DEFAULT 0.00,
          is_verified BOOLEAN DEFAULT TRUE,
          status VARCHAR(32) DEFAULT 'ACTIVE',
          password_hash VARCHAR(255) DEFAULT '',
          created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
          updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
          CONSTRAINT uq_tpa_tenant_user_id UNIQUE (tenant_id, user_id)
        );

        CREATE TABLE IF NOT EXISTS trading_ledger_entries (
          id VARCHAR(64) PRIMARY KEY,
          tenant_id VARCHAR(64) NOT NULL,
          user_id VARCHAR(64) NOT NULL,
          transaction_id VARCHAR(64),
          type VARCHAR(10) NOT NULL,
          category VARCHAR(50) NOT NULL,
          amount NUMERIC(18, 4) NOT NULL,
          balance_before NUMERIC(18, 4) NOT NULL,
          balance_after NUMERIC(18, 4) NOT NULL,
          reference VARCHAR(255),
          created_by VARCHAR(64),
          created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW()
        );

        CREATE TABLE IF NOT EXISTS trading_outbox (
          id VARCHAR(64) PRIMARY KEY,
          event_id VARCHAR(128) NOT NULL UNIQUE,
          tenant_id VARCHAR(64) NOT NULL,
          event_type VARCHAR(64) NOT NULL,
          payload JSONB NOT NULL,
          status VARCHAR(32) NOT NULL DEFAULT 'PENDING',
          attempts INT NOT NULL DEFAULT 0,
          max_attempts INT NOT NULL DEFAULT 5,
          last_error TEXT,
          next_attempt_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
          created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
          processed_at TIMESTAMP WITH TIME ZONE
        );

        CREATE TABLE IF NOT EXISTS payment_settings (
          id VARCHAR(64) PRIMARY KEY,
          tenant_id VARCHAR(64) NOT NULL DEFAULT 'vertex-default',
          bank_name VARCHAR(128) NOT NULL DEFAULT 'HDFC Bank Ltd',
          account_name VARCHAR(128) NOT NULL DEFAULT 'VERTEX TRADING TECHNOLOGIES PVT LTD',
          account_number VARCHAR(64) NOT NULL DEFAULT '50200084729103',
          ifsc_code VARCHAR(32) NOT NULL DEFAULT 'HDFC0001234',
          upi_id VARCHAR(128) NOT NULL DEFAULT 'vertextrading@hdfcbank',
          qr_code_url TEXT DEFAULT '',
          updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW()
        );

        CREATE OR REPLACE VIEW orders AS SELECT * FROM trading_orders;
        CREATE OR REPLACE VIEW trades AS SELECT * FROM trading_trades;
        CREATE OR REPLACE VIEW positions AS SELECT * FROM trading_positions;
        CREATE OR REPLACE VIEW fund_transactions AS SELECT * FROM trading_fund_transactions;
      `;

      if (this.pglite) {
        await this.pglite.exec(ddl);
      } else if (this.pool) {
        await this.pool.query(ddl);
      }
    } catch (schemaErr: any) {
      console.warn('[DB Failover] Notice during fallback schema initialization:', schemaErr.message);
    }
  }

  private async initPgLite(): Promise<void> {
    if (this.pglite) {
      this.isPgLite = true;
      return;
    }
    if (this.pgliteInitPromise) {
      return this.pgliteInitPromise;
    }

    this.pgliteInitPromise = (async () => {
      this.isPgLite = true;
      this.initialized = true;
      const dataDir = path.join(process.cwd(), '.vertex_pg_data');
      if (!fs.existsSync(dataDir)) {
        try {
          fs.mkdirSync(dataDir, { recursive: true });
        } catch {
          // Fallback to memory
        }
      }
      if (fs.existsSync(dataDir)) {
        const pidFile = path.join(dataDir, 'postmaster.pid');
        if (fs.existsSync(pidFile)) {
          try {
            fs.unlinkSync(pidFile);
          } catch {
            // ignore
          }
        }
        // If dataDir exists but PG_VERSION is missing, the cluster is incomplete/corrupted; clean for fresh persistent init
        if (!fs.existsSync(path.join(dataDir, 'PG_VERSION'))) {
          try {
            fs.rmSync(dataDir, { recursive: true, force: true });
          } catch {}
        }
      }

      try {
        this.pglite = new PGlite(dataDir);
        await this.pglite.waitReady;
      } catch (err: any) {
        console.warn('[Postgres] Persistent PGlite dataDir error, performing persistent cluster recovery:', err?.message || err);
        try {
          if (this.pglite) {
            await this.pglite.close().catch(() => {});
          }
          if (fs.existsSync(dataDir)) {
            fs.rmSync(dataDir, { recursive: true, force: true });
          }
          this.pglite = new PGlite(dataDir);
          await this.pglite.waitReady;
        } catch (recoveryErr: any) {
          console.warn('[Postgres] Persistent recovery error, falling back to memory:', recoveryErr?.message || recoveryErr);
          this.pglite = new PGlite();
          await this.pglite.waitReady;
        }
      }
      this.isPgLite = true;
      console.log('[Postgres] Initialized embedded PostgreSQL engine (PGlite)');
      await this.ensureFallbackSchema();
    })();

    try {
      await this.pgliteInitPromise;
    } finally {
      if (!this.pglite) {
        this.pgliteInitPromise = null;
      }
    }
  }

  public async query<T = any>(sql: string, params?: any[]): Promise<QueryResult<T>> {
    await this.init();

    if (this.pool) {
      try {
        const res = await this.pool.query(sql, params);
        return this.normalizePgResult<T>(res);
      } catch (err: any) {
        if (this.isTransientPoolOrNetworkError(err) && !this.isPermanentQuotaOrMissingDbError(err)) {
          await new Promise((r) => setTimeout(r, 250));
          try {
            const retryRes = await this.pool.query(sql, params);
            return this.normalizePgResult<T>(retryRes);
          } catch (retryErr: any) {
            if (this.canFailoverToPgLite(retryErr)) {
              await this.failoverToPgLite(retryErr.message);
              return this.query<T>(sql, params);
            }
            throw retryErr;
          }
        }
        if (this.canFailoverToPgLite(err)) {
          await this.failoverToPgLite(err.message);
          return this.query<T>(sql, params);
        }
        throw err;
      }
    }

    if (this.pglite) {
      const res: any = await this.pglite.query<T>(sql, params);
      return {
        rows: res.rows || [],
        rowCount: res.affectedRows !== undefined ? res.affectedRows : (res.rows ? res.rows.length : 0),
      };
    }

    throw new Error('PostgreSQL database not initialized');
  }

  public async getClient(): Promise<DbClient> {
    await this.init();

    if (this.pool) {
      const acquireClient = async (): Promise<PoolClient> => {
        try {
          return await this.pool!.connect();
        } catch (err: any) {
          if (this.isTransientPoolOrNetworkError(err) && !this.isPermanentQuotaOrMissingDbError(err)) {
            await new Promise((r) => setTimeout(r, 250));
            return await this.pool!.connect();
          }
          throw err;
        }
      };

      try {
        const client: PoolClient = await acquireClient();
        return {
          query: async <T = any>(sql: string, params?: any[]): Promise<QueryResult<T>> => {
            try {
              const res = await client.query(sql, params);
              return this.normalizePgResult<T>(res);
            } catch (err: any) {
              if (this.isTransientPoolOrNetworkError(err) && !this.isPermanentQuotaOrMissingDbError(err)) {
                await new Promise((r) => setTimeout(r, 250));
                const retryRes = await client.query(sql, params);
                return this.normalizePgResult<T>(retryRes);
              }
              if (this.canFailoverToPgLite(err)) {
                await this.failoverToPgLite(err.message);
                return this.query<T>(sql, params);
              }
              throw err;
            }
          },
          release: () => client.release(),
        };
      } catch (err: any) {
        if (this.canFailoverToPgLite(err)) {
          await this.failoverToPgLite(err.message);
          return this.getClient();
        }
        throw err;
      }
    }

    if (this.pglite) {
      const pglite = this.pglite;
      return {
        query: async <T = any>(sql: string, params?: any[]): Promise<QueryResult<T>> => {
          const res: any = await pglite.query<T>(sql, params);
          return {
            rows: res.rows || [],
            rowCount: res.affectedRows !== undefined ? res.affectedRows : (res.rows ? res.rows.length : 0),
          };
        },
        release: () => {
          // No-op for embedded pglite
        },
      };
    }

    throw new Error('PostgreSQL database not initialized');
  }

  private transactionMutex: Promise<any> = Promise.resolve();

  /**
   * Executes a transaction callback.
   * Begins transaction, passes client to callback, commits if callback resolves,
   * rolls back if callback throws. Fails over to PGlite cleanly if external DB fails.
   */
  public async transaction<T>(fn: (client: DbClient) => Promise<T>, retriedAfterFailover = false, retriedTransient = false): Promise<T> {
    await this.init();

    if (this.isPgLite || !this.pool) {
      let releaseMutex: () => void = () => {};
      const prev = this.transactionMutex;
      this.transactionMutex = new Promise<void>((resolve) => {
        releaseMutex = resolve;
      });
      await prev;

      const client = await this.getClient();
      try {
        await client.query('BEGIN');
        const result = await fn(client);
        await client.query('COMMIT');
        return result;
      } catch (err) {
        try {
          await client.query('ROLLBACK');
        } catch (rbErr) {
          console.error('[Postgres] Rollback error:', rbErr);
        }
        throw err;
      } finally {
        client.release();
        releaseMutex();
      }
    }

    let poolClient: PoolClient | null = null;
    try {
      poolClient = await this.pool.connect();
      const txClient: DbClient = {
        query: async <Q = any>(sql: string, params?: any[]): Promise<QueryResult<Q>> => {
          const res = await poolClient!.query(sql, params);
          return this.normalizePgResult<Q>(res);
        },
        release: () => {},
      };
      await txClient.query('BEGIN');
      const result = await fn(txClient);
      await txClient.query('COMMIT');
      return result;
    } catch (err: any) {
      if (poolClient) {
        try {
          await poolClient.query('ROLLBACK');
        } catch (rbErr) {
          if (!this.isTransientPoolOrNetworkError(rbErr) && !this.isPermanentQuotaOrMissingDbError(rbErr)) {
            console.error('[Postgres] Rollback error:', rbErr);
          }
        }
      }
      if (!retriedTransient && !retriedAfterFailover && this.isTransientPoolOrNetworkError(err) && !this.isPermanentQuotaOrMissingDbError(err)) {
        if (poolClient) {
          try { poolClient.release(true); } catch {}
          poolClient = null;
        }
        await new Promise((r) => setTimeout(r, 250));
        return this.transaction(fn, retriedAfterFailover, true);
      }
      if (!retriedAfterFailover && this.canFailoverToPgLite(err)) {
        if (poolClient) {
          try { poolClient.release(true); } catch {}
          poolClient = null;
        }
        await this.failoverToPgLite(err.message);
        return this.transaction(fn, true, retriedTransient);
      }
      throw err;
    } finally {
      if (poolClient) {
        try { poolClient.release(); } catch {}
      }
    }
  }

  public async close(): Promise<void> {
    if (this.pool) {
      await this.pool.end();
      this.pool = null;
    }
    if (this.pglite) {
      await this.pglite.close();
      this.pglite = null;
    }
    this.initialized = false;
    this.initPromise = null;
    this.pgliteInitPromise = null;
  }

  public isUsingPgLite(): boolean {
    return this.isPgLite;
  }
}

export const pgDb = new PostgresDatabase();
