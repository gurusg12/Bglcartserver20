import { Router } from 'express';
import { asyncHandler } from '../../utils/errors.js';
import { sendSuccess } from '../../utils/helpers.js';
import { requireAuth } from '../../middleware/auth.js';
import { validate } from '../../middleware/validate.js';
import { env } from '../../config/env.js';
import {
  customerRegisterSchema,
  sellerApplySchema,
  loginSchema,
  setupAdminSchema,
  changePasswordSchema,
  updateProfileSchema,
} from './auth.validation.js';
import {
  getAuthStatus,
  setupInitialSuperAdmin,
  registerCustomer,
  applyAsSeller,
  loginUser,
  changePassword,
  updateProfile,
} from './auth.service.js';

const router = Router();

function cookieOptions(req) {
  const isHttps = req.secure || req.headers['x-forwarded-proto'] === 'https' || env.isProd;
  return {
    httpOnly: true,
    secure: isHttps,
    sameSite: isHttps ? 'none' : 'lax',
    ...(isHttps ? { partitioned: true } : {}),
    path: '/',
  };
}

function attachSessionCookie(req, res, token) {
  res.cookie('bgl_token', token, {
    ...cookieOptions(req),
    maxAge: 24 * 60 * 60 * 1000,
  });
}

router.get('/status', asyncHandler(async (_req, res) => {
  sendSuccess(res, getAuthStatus(), 'Auth status retrieved');
}));

router.post('/setup-admin', validate(setupAdminSchema), asyncHandler(async (req, res) => {
  const { user, token } = setupInitialSuperAdmin(req.body);
  attachSessionCookie(req, res, token);
  sendSuccess(res, { user, token }, 'Super Admin account initialized.', 201);
}));

router.post('/register', validate(customerRegisterSchema), asyncHandler(async (req, res) => {
  const { user, token } = registerCustomer(req.body);
  attachSessionCookie(req, res, token);
  sendSuccess(res, { user, token }, 'Account created successfully.', 201);
}));

router.post('/register-seller', validate(sellerApplySchema), asyncHandler(async (req, res) => {
  const { user, token } = applyAsSeller(req.body);
  attachSessionCookie(req, res, token);
  sendSuccess(res, { user, token }, 'Seller application submitted.', 201);
}));

router.post('/login', validate(loginSchema), asyncHandler(async (req, res) => {
  const { user, token } = loginUser(req.body);
  attachSessionCookie(req, res, token);
  sendSuccess(res, { user, token }, 'Signed in successfully.');
}));

router.post('/logout', (req, res) => {
  res.clearCookie('bgl_token', cookieOptions(req));
  sendSuccess(res, null, 'Signed out successfully.');
});

router.get('/me', requireAuth, asyncHandler(async (req, res) => {
  sendSuccess(res, req.user, 'Current user profile');
}));

router.put('/profile', requireAuth, validate(updateProfileSchema), asyncHandler(async (req, res) => {
  const user = updateProfile(req.user.id, req.body);
  sendSuccess(res, user, 'Profile updated.');
}));

router.put('/password', requireAuth, validate(changePasswordSchema), asyncHandler(async (req, res) => {
  changePassword(req.user.id, req.body.current_password, req.body.new_password);
  sendSuccess(res, null, 'Password updated successfully.');
}));

export default router;
