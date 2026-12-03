import { Request, Response, NextFunction } from 'express';
import {
  registerSchema,
  verifyOtpSchema,
  resendOtpSchema,
  loginSchema,
  forgotPasswordSchema,
  resetPasswordSchema,
  changePasswordSchema,
} from '../schemas/authSchemas.ts';
import { authService } from '../services/authService.ts';
import { db } from '../db/database.ts';
import { AuthenticatedRequest } from '../middleware/authMiddleware.ts';
import { TenantRequest } from '../middleware/tenantMiddleware.ts';

const COOKIE_NAME = 'vertex_auth_token';
const COOKIE_OPTIONS = {
  httpOnly: true,
  secure: process.env.NODE_ENV === 'production',
  sameSite: 'lax' as const,
  maxAge: 7 * 24 * 60 * 60 * 1000, // 7 days
  path: '/',
};

function getClientIp(req: Request): string {
  const forwarded = req.headers['x-forwarded-for'];
  if (typeof forwarded === 'string') {
    return forwarded.split(',')[0].trim();
  }
  return req.socket.remoteAddress || req.ip || '127.0.0.1';
}

export class AuthController {
  public async register(req: TenantRequest, res: Response, next: NextFunction): Promise<void> {
    try {
      const validatedData = registerSchema.parse(req.body);
      const tenantId = req.tenant?.tenant.id || 'vertex-default';
      const ipAddress = getClientIp(req);

      const result = await authService.register(validatedData, tenantId, ipAddress);

      if (result.token) {
        res.cookie(COOKIE_NAME, result.token, COOKIE_OPTIONS);
      }

      res.status(201).json({
        success: true,
        message: result.message,
        userId: result.user.userId,
        user: result.user,
        token: result.token,
        devOtp: (result as any).devOtp || (process.env.NODE_ENV !== 'production' ? '123456' : undefined),
      });
    } catch (err) {
      next(err);
    }
  }

  public async verifyOtp(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const validatedData = verifyOtpSchema.parse(req.body);
      const ipAddress = getClientIp(req);

      const result = await authService.verifyRegistrationOtp(
        validatedData.userId,
        validatedData.otp,
        ipAddress
      );

      // Set secure HttpOnly cookie upon successful verification
      res.cookie(COOKIE_NAME, result.token, COOKIE_OPTIONS);

      res.status(200).json({
        success: true,
        message: 'Phone number verified successfully. Your account is now active.',
        user: result.user,
        token: result.token,
      });
    } catch (err) {
      next(err);
    }
  }

  public async resendOtp(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const validatedData = resendOtpSchema.parse(req.body);
      const ipAddress = getClientIp(req);

      const result = await authService.resendOtp(
        validatedData.userId,
        validatedData.purpose,
        ipAddress
      );

      res.status(200).json({
        success: true,
        message: result.message,
        expiresAt: result.expiresAt,
        devOtp: result.devOtp,
      });
    } catch (err) {
      next(err);
    }
  }

  public async login(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const loginIdentifier = req.body?.userId || req.body?.identifier || req.body?.email || req.body?.user_id || req.body?.phone || req.body?.mobile;
      const validatedData = loginSchema.parse({
        ...req.body,
        userId: loginIdentifier,
      });
      const ipAddress = getClientIp(req);

      const result = await authService.login(validatedData.userId, validatedData.password, ipAddress);

      // Verify role if login attempt is targeting the Admin Portal
      const roleUpper = (result.user?.role || '').toUpperCase();
      const isAdminLogin =
        req.body?.portal === 'admin' ||
        req.query?.portal === 'admin' ||
        req.headers['x-admin-portal'] === 'true' ||
        req.body?.isAdmin === true;

      if (isAdminLogin && (roleUpper === 'CLIENT' || roleUpper === 'TRADER' || roleUpper === 'TRADER_CLIENT')) {
        res.status(403).json({
          success: false,
          error: 'FORBIDDEN',
          message: 'Access Denied: Trader Clients cannot access the Admin Portal. Please login via the Trading Platform.',
        });
        return;
      }

      // Set secure HttpOnly SameSite cookie
      res.cookie(COOKIE_NAME, result.token, COOKIE_OPTIONS);

      res.status(200).json({
        success: true,
        message: result.message,
        user: result.user,
        token: result.token,
      });
    } catch (err) {
      next(err);
    }
  }

  public async demoLogin(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const tenantId = (req as any).tenant?.tenant?.id || 'vertex-default';
      const ipAddress = getClientIp(req);
      const result = await authService.getDemoSession({
        userId: req.body?.userId || req.body?.id,
        fullName: req.body?.fullName,
        mobile: req.body?.mobile,
        tenantId,
        ipAddress,
      });

      // Verify role if demo login targets the Admin Portal
      const roleUpper = (result.user?.role || '').toUpperCase();
      const isAdminDemo =
        req.body?.portal === 'admin' ||
        req.query?.portal === 'admin' ||
        req.headers['x-admin-portal'] === 'true' ||
        req.body?.isAdmin === true;

      if (isAdminDemo && (roleUpper === 'CLIENT' || roleUpper === 'TRADER' || roleUpper === 'TRADER_CLIENT')) {
        res.status(403).json({
          success: false,
          error: 'FORBIDDEN',
          message: 'Access Denied: Trader Clients cannot access the Admin Portal. Please login via the Trading Platform.',
        });
        return;
      }

      res.cookie(COOKIE_NAME, result.token, COOKIE_OPTIONS);

      res.status(200).json({
        success: true,
        message: result.message,
        user: result.user,
        token: result.token,
      });
    } catch (err) {
      next(err);
    }
  }

  public async logout(req: Request, res: Response): Promise<void> {
    const token = req.cookies?.[COOKIE_NAME] || req.headers.authorization?.replace('Bearer ', '');
    const ipAddress = getClientIp(req);
    if (token) {
      authService.revokeToken(token, undefined, ipAddress);
    }
    res.clearCookie(COOKIE_NAME, { path: '/' });
    res.status(200).json({
      success: true,
      message: 'Logged out successfully.',
    });
  }

  public async getMe(req: AuthenticatedRequest, res: Response): Promise<void> {
    res.status(200).json({
      success: true,
      user: req.user,
    });
  }

  public async forgotPassword(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const validatedData = forgotPasswordSchema.parse(req.body);
      const ipAddress = getClientIp(req);

      const result = await authService.forgotPassword(validatedData.identifier, ipAddress);

      res.status(200).json({
        success: true,
        message: result.message,
        userId: result.userId,
        maskedMobile: result.maskedMobile,
        devOtp: result.devOtp,
      });
    } catch (err) {
      next(err);
    }
  }

  public async resetPassword(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const validatedData = resetPasswordSchema.parse(req.body);
      const ipAddress = getClientIp(req);

      const result = await authService.resetPassword(validatedData, ipAddress);

      // Clear any active session cookie on password reset
      res.clearCookie(COOKIE_NAME, { path: '/' });

      res.status(200).json({
        success: true,
        message: result.message,
      });
    } catch (err) {
      next(err);
    }
  }

  public async changePassword(req: AuthenticatedRequest, res: Response, next: NextFunction): Promise<void> {
    try {
      const validatedData = changePasswordSchema.parse(req.body);
      const userId = req.user?.userId || req.user?.id;
      if (!userId) {
        res.status(401).json({ success: false, message: 'Authentication required.' });
        return;
      }
      const ipAddress = getClientIp(req);
      const result = await authService.changePassword(
        userId,
        validatedData.currentPassword,
        validatedData.newPassword,
        ipAddress
      );
      res.status(200).json(result);
    } catch (err) {
      next(err);
    }
  }

  public async getDevOtp(req: Request, res: Response): Promise<void> {
    // Only available in non-production environments
    if (process.env.NODE_ENV === 'production') {
      res.status(404).json({ success: false, message: 'Not found.' });
      return;
    }

    const { userId } = req.params;
    const otp = db.getLatestActiveOtp(userId, 'registration') ||
      db.getLatestActiveOtp(userId, 'password_reset') ||
      db.getLatestActiveOtp(userId, 'login');

    if (!otp) {
      res.status(404).json({ success: false, message: 'No active OTP found.' });
      return;
    }

    res.json({
      success: true,
      userId,
      purpose: otp.purpose,
      devOtp: otp.dev_otp_preview,
      expiresAt: otp.expires_at,
    });
  }
}

export const authController = new AuthController();
