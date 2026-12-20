import { z } from 'zod';

export const customerRegisterSchema = z.object({
  full_name: z.string().trim().min(2, 'Full name is required').max(100),
  mobile: z.string().trim().regex(/^[0-9]{10,15}$/, 'Enter a valid 10–15 digit mobile number'),
  email: z.string().trim().email('Invalid email').optional().or(z.literal('')),
  password: z.string().min(6, 'Password must be at least 6 characters').max(100),
  confirm_password: z.string(),
  address_line: z.string().trim().min(5, 'Delivery address is required').max(300),
  city: z.string().trim().min(2, 'City is required').max(100),
  state: z.string().trim().min(2, 'State is required').max(100),
  pin_code: z.string().trim().regex(/^[0-9]{5,8}$/, 'Enter a valid PIN code'),
  referral_code: z.string().trim().max(24).optional().or(z.literal('')),
}).refine((d) => d.password === d.confirm_password, {
  message: 'Passwords do not match',
  path: ['confirm_password'],
});

export const sellerApplySchema = z.object({
  firm_name: z.string().trim().min(2, 'Firm name is required').max(120),
  owner_name: z.string().trim().min(2, 'Owner name is required').max(100),
  username: z.string().trim().regex(/^[a-zA-Z0-9_.-]{3,40}$/, 'Username must be 3–40 alphanumeric characters'),
  mobile: z.string().trim().regex(/^[0-9]{10,15}$/, 'Valid mobile number required'),
  email: z.string().trim().email('Valid email required').optional().or(z.literal('')),
  password: z.string().min(6, 'Password must be at least 6 characters').max(100),
  address: z.string().trim().min(4, 'Address is required').max(300),
  city: z.string().trim().min(2).max(100),
  state: z.string().trim().min(2).max(100),
  pin_code: z.string().trim().regex(/^[0-9]{5,8}$/),
  gstin: z.string().trim().max(20).optional().or(z.literal('')),
  business_category: z.string().trim().max(80).default('General'),
  business_description: z.string().trim().max(600).optional().or(z.literal('')),
});

export const loginSchema = z.object({
  identifier: z.string().trim().min(1, 'Login ID or mobile number is required').max(120),
  password: z.string().min(1, 'Password is required').max(120),
  expected_role: z.enum(['SUPER_ADMIN', 'SELLER', 'CUSTOMER']).optional(),
});

export const setupAdminSchema = z.object({
  username: z.string().trim().regex(/^[a-zA-Z0-9_.-]{3,40}$/).default('admin'),
  full_name: z.string().trim().min(2).max(100).default('Super Administrator'),
  password: z.string().min(6, 'Password must be at least 6 characters').max(120),
  confirm_password: z.string(),
}).refine((d) => d.password === d.confirm_password, {
  message: 'Passwords do not match',
  path: ['confirm_password'],
});

export const changePasswordSchema = z.object({
  current_password: z.string().min(1),
  new_password: z.string().min(6).max(120),
});

export const updateProfileSchema = z.object({
  full_name: z.string().trim().min(2).max(100),
  email: z.string().trim().email().optional().or(z.literal('')),
  mobile: z.string().trim().regex(/^[0-9]{10,15}$/).optional(),
});
